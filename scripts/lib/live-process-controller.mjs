import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { clearTimeout } from "node:timers";

import {
  acquireLiveHostLease,
  reserveLiveHostLease,
  unreserveLiveHostLease,
} from "./live-host-lease.mjs";

const LIVE_EXECUTABLE_SUFFIX = ".app/Contents/MacOS/Live";

export async function listLiveProcesses() {
  const result = await runProcess("ps", ["-axo", "pid=,lstart=,command="], {
    timeoutMs: 10_000,
  });
  if (result.status !== 0) {
    throw new Error(`Unable to inspect processes: ${result.stderr.trim()}`);
  }
  return result.stdout
    .split("\n")
    .map(parseProcessLine)
    .filter(
      (process) =>
        process !== undefined &&
        process.command.includes(LIVE_EXECUTABLE_SUFFIX),
    );
}

function parseProcessLine(line) {
  const match = line.match(
    /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/,
  );
  if (!match) return undefined;
  return {
    pid: Number(match[1]),
    startedAt: match[2],
    command: match[3],
  };
}

export class LiveProcessController {
  #owned;
  #listProcesses;
  #run;
  #kill;
  #sleep;
  #randomUUID;
  #requestQuit;
  #handleStartupDialogs;
  #requestLaunch;
  #hostLease;
  #borrowedLease;
  #acquireHostLease;
  #leasePromise;
  #reserved = false;
  #launchRequested = false;
  #launching = false;

  constructor({
    listProcesses = listLiveProcesses,
    run = runProcess,
    kill = process.kill.bind(process),
    sleep = delay,
    randomUUID: createRunId = randomUUID,
    requestQuit = requestLiveQuit,
    handleStartupDialogs = dismissKnownLiveStartupDialogs,
    requestLaunch,
    hostLease,
    acquireHostLease = acquireLiveHostLease,
  } = {}) {
    this.#listProcesses = listProcesses;
    this.#run = run;
    this.#kill = kill;
    this.#sleep = sleep;
    this.#randomUUID = createRunId;
    this.#requestQuit = requestQuit;
    this.#handleStartupDialogs = handleStartupDialogs;
    this.#requestLaunch = requestLaunch;
    this.#hostLease = hostLease;
    this.#borrowedLease = hostLease !== undefined;
    this.#acquireHostLease = acquireHostLease;
  }

  publicRecord() {
    return this.#owned === undefined ? undefined : { ...this.#owned };
  }

  async assertNoPreExistingLive() {
    await this.#ensureLease();
    try {
      const existing = await this.#listProcesses();
      if (existing.length > 0) {
        throw new Error(
          `Ableton Live is already running (PID${existing.length === 1 ? "" : "s"} ${existing.map(({ pid }) => pid).join(", ")}). Close it before starting mutation smoke tests.`,
        );
      }
    } catch (error) {
      if (!this.#launchRequested) await this.close();
      throw error;
    }
  }

  async #ensureLease() {
    if (this.#leasePromise !== undefined) return this.#leasePromise;
    this.#leasePromise = (async () => {
      this.#hostLease ??= await this.#acquireHostLease();
      await reserveLiveHostLease(this.#hostLease, this);
      this.#reserved = true;
    })();
    try {
      await this.#leasePromise;
    } finally {
      this.#leasePromise = undefined;
    }
  }

  /** Release a preflight-only reservation; never abandon uncertain launched processes. */
  async close() {
    if (!this.#reserved) return;
    if (this.#owned !== undefined || this.#launchRequested) {
      this.#hostLease.retain();
      throw new Error("Live cleanup is uncertain; retaining host lease");
    }
    await this.#hostLease.assertOwned();
    unreserveLiveHostLease(this.#hostLease, this);
    this.#reserved = false;
    if (!this.#borrowedLease) {
      await this.#hostLease.release();
      this.#hostLease = undefined;
    }
  }

  async launch(
    applicationPath,
    timeoutMs = this.#requestLaunch === undefined ? 90_000 : 600_000,
    options = {},
  ) {
    if (this.#launching || this.#owned !== undefined || this.#launchRequested) {
      throw new Error(
        "This controller already owns or is launching a Live process",
      );
    }
    this.#launching = true;
    try {
      options.signal?.throwIfAborted();
      return await this.#launchUnderLease(applicationPath, timeoutMs, options);
    } catch (error) {
      if (this.#launchRequested) this.#hostLease.retain();
      else await this.close();
      throw error;
    } finally {
      this.#launching = false;
    }
  }

  async #launchUnderLease(
    applicationPath,
    timeoutMs,
    { fixturePath, signal, producerDiscovery } = {},
  ) {
    if (this.#owned !== undefined) {
      throw new Error("This controller already owns a Live process");
    }
    await this.assertNoPreExistingLive();
    if (fixturePath !== undefined) {
      const path = resolve(fixturePath);
      const suffix = relative(resolve(".test-artifacts"), path);
      const info = await lstat(path);
      if (
        !path.endsWith(".als") ||
        suffix.startsWith(`..${sep}`) ||
        suffix === ".." ||
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size === 0 ||
        info.size > 8 * 1024 * 1024 ||
        (await realpath(path)) !== path
      )
        throw new Error("Startup fixture must be a bounded runner-owned Set");
      fixturePath = path;
    }
    await this.assertNoPreExistingLive();
    await this.#hostLease.assertOwned();
    signal?.throwIfAborted();
    this.#launchRequested = true;
    if (this.#requestLaunch !== undefined) {
      if (fixturePath === undefined) await this.#requestLaunch(applicationPath);
      else await this.#requestLaunch(applicationPath, { fixturePath });
    } else {
      const launched = await this.#run(
        "open",
        [
          "-n",
          ...(producerDiscovery
            ? [
                "--env",
                `ABLETON_AGENT_SIGNAL_INGRESS_DESCRIPTOR=${producerDiscovery.descriptorPath}`,
                "--env",
                `ABLETON_AGENT_SIGNAL_INGRESS_SECRET_PATH=${producerDiscovery.secretPath}`,
              ]
            : []),
          "-a",
          applicationPath,
          ...(fixturePath === undefined ? [] : [fixturePath]),
        ],
        {
          timeoutMs: 15_000,
        },
      );
      if (launched.status !== 0) {
        throw new Error(`Unable to launch Live: ${launched.stderr.trim()}`);
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      await this.#hostLease.assertOwned();
      const candidates = await this.#listProcesses();
      if (candidates.length === 1) {
        if (
          candidates[0].command !== `${applicationPath}/Contents/MacOS/Live`
        ) {
          throw new Error(
            "Launched Live executable does not match the requested application",
          );
        }
        this.#owned = {
          ...candidates[0],
          applicationPath,
          runId: this.#randomUUID(),
          recordedAt: new Date().toISOString(),
        };
        return this.publicRecord();
      }

      if (candidates.length > 1) {
        throw new Error(
          "Live launch produced multiple candidate processes; ownership is ambiguous",
        );
      }
      await this.#sleep(500);
    }
    throw new Error("Timed out waiting for the runner-launched Live process");
  }

  async validateOwnership() {
    if (this.#owned === undefined) {
      throw new Error("No runner-owned Live process is recorded");
    }
    await this.#hostLease.assertOwned();
    const current = (await this.#listProcesses()).find(
      ({ pid }) => pid === this.#owned.pid,
    );
    if (
      current === undefined ||
      current.startedAt !== this.#owned.startedAt ||
      current.command !== this.#owned.command
    ) {
      throw new Error(
        "Runner-owned Live process identity no longer matches; refusing process control",
      );
    }
    return current;
  }

  async dismissKnownStartupDialogs(options = {}) {
    await this.validateOwnership();
    return this.#handleStartupDialogs({
      ...options,
      launchedAt: this.#owned.recordedAt,
      pid: this.#owned.pid,
    });
  }

  async hasLoadedFixture(fixturePath) {
    await this.validateOwnership();
    return hasLoadedLiveFixture(
      await readRecentLiveLog(),
      fixturePath,
      this.#owned.recordedAt,
    );
  }

  async gracefulStop(timeoutMs = 20_000) {
    const owned = await this.validateOwnership();
    await this.#requestQuit(owned);
    if (!(await this.#waitForExit(owned.pid, timeoutMs))) {
      throw new Error(
        `Runner-owned Live PID ${owned.pid} did not exit gracefully; manual intervention is required`,
      );
    }
    this.#owned = undefined;
    this.#launchRequested = false;
    await this.close();
  }

  async discardAfterFailure(timeoutMs = 5_000) {
    const owned = await this.validateOwnership();
    try {
      await this.#requestQuit(owned);
    } catch {
      await this.#signalOwnedIfRunning(owned.pid, "SIGTERM");
    }
    if (!(await this.#waitForExit(owned.pid, timeoutMs))) {
      await this.#signalOwnedIfRunning(owned.pid, "SIGTERM");
    }
    if (!(await this.#waitForExit(owned.pid, timeoutMs))) {
      await this.#signalOwnedIfRunning(owned.pid, "SIGKILL");
      if (!(await this.#waitForExit(owned.pid, 5_000))) {
        throw new Error(
          `Unable to terminate runner-owned Live PID ${owned.pid}`,
        );
      }
    }
    this.#owned = undefined;
    this.#launchRequested = false;
    await this.close();
  }

  async #signalOwnedIfRunning(pid, signal) {
    if (this.#processHasExited(pid)) return;
    await this.validateOwnership();
    try {
      this.#kill(pid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }

  async #waitForExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.#processHasExited(pid)) return true;
      await this.#sleep(250);
    }
    return this.#processHasExited(pid);
  }

  #processHasExited(pid) {
    try {
      this.#kill(pid, 0);
      return false;
    } catch (error) {
      if (error?.code === "ESRCH") return true;
      throw error;
    }
  }
}

export function createComputerUseLiveController({ hostLease } = {}) {
  return new LiveProcessController({
    hostLease,
    requestLaunch: async (applicationPath) => {
      console.log(
        JSON.stringify({
          type: "runner.launch_requested",
          applicationPath,
          launchVia: "computer-use",
          startedAt: new Date().toISOString(),
        }),
      );
    },
    handleStartupDialogs: async () => "none",
    requestQuit: async (owned) => {
      process.kill(owned.pid, "SIGTERM");
    },
  });
}

async function requestLiveQuit(owned) {
  const script = `
use framework "AppKit"
set liveApplication to current application's NSRunningApplication's runningApplicationWithProcessIdentifier:${owned.pid}
if liveApplication is missing value then return
liveApplication's terminate()
delay 1
try
  tell application "System Events"
    if exists (first process whose unix id is ${owned.pid}) then
      tell (first process whose unix id is ${owned.pid})
        set handled to false
        repeat 20 times
          if exists sheet 1 of window 1 then
            if exists button "Don't Save" of sheet 1 of window 1 then
              click button "Don't Save" of sheet 1 of window 1
              set handled to true
              exit repeat
            end if
          else if exists button "Don't Save" of window 1 then
            click button "Don't Save" of window 1
            set handled to true
            exit repeat
          end if
          delay 0.1
        end repeat
        if not handled then
          set frontmost to true
          key code 48 using shift down
          key code 48 using shift down
          key code 49
        end if
      end tell
    end if
  end tell
end try
`;
  const result = await runProcess("osascript", ["-e", script], {
    timeoutMs: 10_000,
  });
  if (result.status !== 0) {
    throw new Error(`Unable to request a clean Live quit: ${result.stderr}`);
  }
}

async function dismissKnownLiveStartupDialogs({
  discardRecovery = false,
  launchedAt,
  pid,
} = {}) {
  const recoveryAvailable =
    discardRecovery &&
    (await hasUnresolvedRecentLiveLogMessage(
      "Live unexpectedly quit while you were working on the Live Set",
      launchedAt,
      [
        "Message Box: Audio is disabled.",
        "Ableton Agent listening",
        "Default App: End ExchangeDocument",
      ],
    ));
  const audioDisabled = await hasUnresolvedRecentLiveLogMessage(
    "Audio is disabled. Please choose an audio output device in the Audio Preferences.",
    launchedAt,
    [
      "Ableton Agent listening",
      "Default App: End ExchangeDocument",
      "Finish building application",
    ],
  );
  const script = `
use framework "AppKit"

set liveApplication to current application's NSRunningApplication's runningApplicationWithProcessIdentifier:${pid}
if liveApplication is missing value then return "none"
liveApplication's activateWithOptions:3
delay 0.25

tell application "System Events"
  if not (exists (first process whose unix id is ${pid})) then return "none"
  tell (first process whose unix id is ${pid})
    if ${recoveryAvailable ? "true" : "false"} then
      set frontmost to true
      delay 0.25
      if exists button "No" of window 1 then
        click button "No" of window 1
      else
        key code 48 using shift down
        key code 49
      end if
      return "recovery-discarded"
    end if
    if ${audioDisabled ? "true" : "false"} then
      set frontmost to true
      delay 0.25
      if exists button 1 of window 1 then
        click button 1 of window 1
      else
        key code 36
      end if
      return "audio-disabled"
    end if
    repeat with liveWindow in windows
      set dialogText to ""
      try
        set dialogText to (value of static texts of liveWindow) as text
      end try
    end repeat
  end tell
end tell
return "none"
`;
  const result = await runProcess("osascript", ["-e", script], {
    timeoutMs: 5_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `Unable to inspect Live startup dialogs. Grant Accessibility permission to the terminal running the suite. ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim() || "none";
}

async function hasUnresolvedRecentLiveLogMessage(
  message,
  launchedAt,
  resolvedBy,
) {
  if (typeof launchedAt !== "string") return false;
  const lines = (await readRecentLiveLog()).split("\n");
  const matchingIndex = lines.findLastIndex((line) => line.includes(message));
  if (!isRecentLiveLogLine(lines[matchingIndex], launchedAt)) return false;
  return !lines
    .slice(matchingIndex + 1)
    .some((line) => resolvedBy.some((marker) => line.includes(marker)));
}

export function hasLoadedLiveFixture(log, fixturePath, launchedAt) {
  const lines = log.split("\n");
  const index = lines.findLastIndex((line) =>
    line.includes('info: Loading document "'),
  );
  if (
    index < 0 ||
    !lines[index].endsWith(`"${fixturePath}"`) ||
    !isRecentLiveLogLine(lines[index], launchedAt)
  )
    return false;
  const remaining = lines.slice(index + 1);
  return (
    remaining.findLastIndex((line) =>
      line.includes("Default App: End ExchangeDocument"),
    ) >
    remaining.findLastIndex((line) =>
      line.includes("Default App: Begin ExchangeDocument"),
    )
  );
}

async function readRecentLiveLog() {
  const preferences = join(homedir(), "Library", "Preferences", "Ableton");
  let directories;
  try {
    directories = await readdir(preferences, { withFileTypes: true });
  } catch {
    return "";
  }
  const logs = await Promise.all(
    directories
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("Live "))
      .map(async (entry) => {
        const path = join(preferences, entry.name, "Log.txt");
        try {
          return { path, modifiedAt: (await stat(path)).mtimeMs };
        } catch {
          return undefined;
        }
      }),
  );
  const newest = logs
    .filter((entry) => entry !== undefined)
    .sort((left, right) => right.modifiedAt - left.modifiedAt)[0];
  if (newest === undefined) return "";
  return readRecentFile(newest.path);
}

function isRecentLiveLogLine(line, launchedAt) {
  if (line === undefined || typeof launchedAt !== "string") return false;
  const timestamp = line.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)/,
  )?.[1];
  if (timestamp === undefined) return false;
  const normalizedTimestamp = timestamp.replace(/(\.\d{3})\d+$/, "$1");
  return (
    new Date(normalizedTimestamp).getTime() >=
    new Date(launchedAt).getTime() - 2_000
  );
}

async function readRecentFile(path, maximumBytes = 256_000) {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(size, maximumBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

export function runProcess(
  command,
  args,
  { env = process.env, timeoutMs = 30_000, maxOutputBytes = 2_000_000 } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current, chunk) =>
      `${current}${String(chunk)}`.slice(-maxOutputBytes);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch (error) {
        if (error?.code !== "ESRCH") reject(error);
      }
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
