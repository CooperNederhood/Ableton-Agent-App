export interface OwnedLiveRecord {
  pid: number;
  startedAt: string;
  command: string;
  applicationPath: string;
  runId: string;
  recordedAt: string;
}
export function runProcess(
  command: string,
  args: readonly string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxOutputBytes?: number;
  },
): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}>;
export function listLiveProcesses(): Promise<
  {
    pid: number;
    startedAt: string;
    command: string;
  }[]
>;
export class LiveProcessController {
  constructor(options?: {
    hostLease?: LiveHostLease;
    acquireHostLease?: () => Promise<LiveHostLease>;
    listProcesses?: typeof listLiveProcesses;
    run?: typeof runProcess;
    kill?: typeof process.kill;
    sleep?: (milliseconds: number) => Promise<void>;
    randomUUID?: () => string;
    requestQuit?: (
      owned: Pick<OwnedLiveRecord, "pid" | "startedAt" | "command">,
    ) => Promise<void>;
    handleStartupDialogs?: (options: {
      discardRecovery?: boolean;
      launchedAt: string;
      pid: number;
    }) => Promise<string>;
    requestLaunch?: (
      applicationPath: string,
      options?: { fixturePath?: string },
    ) => Promise<void>;
  });
  publicRecord(): OwnedLiveRecord | undefined;
  close(): Promise<void>;
  assertNoPreExistingLive(): Promise<void>;
  launch(
    applicationPath: string,
    timeoutMs?: number,
    options?: {
      fixturePath?: string;
      signal?: AbortSignal;
      producerDiscovery?: { descriptorPath: string; secretPath: string };
    },
  ): Promise<OwnedLiveRecord>;
  validateOwnership(): Promise<{
    pid: number;
    startedAt: string;
    command: string;
  }>;
  dismissKnownStartupDialogs(options?: {
    discardRecovery?: boolean;
  }): Promise<string>;
  hasLoadedFixture(fixturePath: string): Promise<boolean>;
  gracefulStop(timeoutMs?: number): Promise<void>;
  discardAfterFailure(timeoutMs?: number): Promise<void>;
}

export function hasLoadedLiveFixture(
  log: string,
  fixturePath: string,
  launchedAt: string,
): boolean;

export function createComputerUseLiveController(options?: {
  hostLease?: LiveHostLease;
}): LiveProcessController;
import type { LiveHostLease } from "./live-host-lease.mjs";
