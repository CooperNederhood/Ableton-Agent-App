import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ToolApprovalRequest } from "@ableton-agent/tools";
import {
  sanitizePersistedText,
  sanitizeTelemetryAttributes,
} from "@ableton-agent/observability";

import {
  approvalToolSchema,
  type ApprovalDecision,
  type ApprovalRequest,
  type DesktopPreferences,
} from "../contracts.js";

export interface ApprovalAttribution {
  readonly agentInstanceId?: string;
  readonly sdkSessionId?: string;
  readonly trace?: NonNullable<ToolApprovalRequest["trace"]>;
}

export type AutoApprovedAgentInstanceIds =
  ReadonlySet<string> | (() => ReadonlySet<string>);

interface PendingApproval {
  readonly explicit: boolean;
  readonly attribution: ApprovalAttribution;
  readonly resolve: (approved: boolean) => void;
}

/**
 * Maps a shared tool approval request into the desktop approval view model.
 * Risk is derived from tool metadata, never guessed from the tool name.
 */
export function toDesktopApproval(
  id: string,
  request: ToolApprovalRequest,
): ApprovalRequest {
  const risk =
    request.metadata.risk === "reversible"
      ? "medium"
      : request.metadata.risk === "read"
        ? "low"
        : "high";
  const sessionLaunch =
    request.metadata.name === "ableton_listening" &&
    request.arguments.action === "play-session-and-listen";
  const args = sanitizeTelemetryAttributes(request.arguments, {
    maxBytes: 16_384,
    maxStringCharacters: 2_048,
    maxArrayItems: 128,
    maxObjectFields: 128,
    maxDepth: 8,
  });
  const name = sanitizePersistedText(request.metadata.name).slice(0, 128);
  const originalAction = request.arguments.action;
  const action =
    typeof originalAction === "string"
      ? sanitizePersistedText(originalAction).slice(0, 128)
      : undefined;
  const tool = approvalToolSchema.parse({
    name,
    ...(action === undefined || action.length === 0 ? {} : { action }),
    arguments: args,
    argumentsComplete: false,
  });
  tool.argumentsComplete =
    isDeepStrictEqual(tool.arguments, request.arguments) &&
    name === request.metadata.name &&
    (typeof originalAction !== "string" || action === originalAction);
  return {
    id,
    title: sanitizePersistedText(request.metadata.title).slice(0, 256),
    risk,
    summary:
      name === "ableton_decision_agents" &&
      action === "grant-decision-agent-actions"
        ? `Allow this decision agent to launch only the listed MIDI clips${request.arguments.emptyClip ? " and stop playback on the listed track" : ""} while you play, including after transport stops and when you reopen this session with the same Set. Revoke in Wiring; playing and queued clips are unaffected.`
        : name === "ableton_listening" && action === "play-scene-and-listen"
          ? "Fires the selected Scene once and measures the requested tracks together. Stops transport on release only while the scene playback is still owned."
          : sessionLaunch
            ? "Launches the selected Session clip and starts transport. Playback stays running after completion, failure or cancellation; other selected Session sources may resume. Cancel stops capture only and cannot retract an accepted launch."
            : sanitizePersistedText(
                `The agent requested ${request.metadata.title} (${request.metadata.risk}, ${request.metadata.duration} operation).`,
              ).slice(0, 512),
    changes: Object.entries(args).map(([name, value]) =>
      `${name}: ${JSON.stringify(value)}`.slice(0, 4_096),
    ),
    destructive: request.metadata.risk === "destructive",
    tool,
    ...(request.subagent === undefined
      ? {}
      : {
          subagentLabel: sanitizePersistedText(request.subagent.label).slice(
            0,
            128,
          ),
        }),
  };
}

/**
 * Bridges the shared approval callback and the desktop approval UI.
 *
 * A request is denied instead of left pending when no renderer is listening or
 * when the service shuts down, so the agent never blocks on a prompt nobody
 * can answer.
 */
export class ApprovalCoordinator {
  readonly #pending = new Map<string, PendingApproval>();
  #publish:
    | ((approval: ApprovalRequest, attribution: ApprovalAttribution) => boolean)
    | undefined;

  /** Registers the sink that shows approvals; returns false when unusable. */
  public setPublisher(
    publish: (
      approval: ApprovalRequest,
      attribution: ApprovalAttribution,
    ) => boolean,
  ): () => void {
    this.#publish = publish;
    return () => {
      if (this.#publish === publish) {
        this.#publish = undefined;
        this.denyAll();
      }
    };
  }

  public get pendingCount(): number {
    return this.#pending.size;
  }

  public request(request: ToolApprovalRequest): Promise<boolean> {
    const publish = this.#publish;
    if (!publish) {
      return Promise.resolve(false);
    }
    const id = randomUUID();
    const approval = toDesktopApproval(id, request);
    const explicit =
      request.metadata.name === "ableton_decision_agents" &&
      request.arguments.action === "grant-decision-agent-actions";
    if (explicit && !approval.tool?.argumentsComplete)
      return Promise.resolve(false);
    const attribution: ApprovalAttribution = {
      ...(request.agentInstanceId === undefined
        ? {}
        : { agentInstanceId: request.agentInstanceId }),
      ...(request.sdkSessionId === undefined
        ? {}
        : {
            sdkSessionId: sanitizePersistedText(request.sdkSessionId).slice(
              0,
              256,
            ),
          }),
      ...(request.trace === undefined
        ? {}
        : {
            trace: {
              traceId: sanitizePersistedText(request.trace.traceId).slice(
                0,
                256,
              ),
              correlationId: sanitizePersistedText(
                request.trace.correlationId,
              ).slice(0, 256),
              causationId: sanitizePersistedText(
                request.trace.causationId,
              ).slice(0, 256),
            },
          }),
    };
    if (!publish(approval, attribution)) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      this.#pending.set(id, { attribution, resolve, explicit });
    });
  }

  /** Resolves a pending approval; false when the id is unknown or stale. */
  public resolve(id: string, decision: ApprovalDecision): boolean {
    const pending = this.#pending.get(id);
    if (!pending) return false;
    this.#pending.delete(id);
    pending.resolve(decision === "approve");
    return true;
  }

  /** Approves pending requests attributed to one of the selected agents. */
  public approveForAgentInstanceIds(
    agentInstanceIds: ReadonlySet<string>,
  ): number {
    return this.resolveForAgentInstanceIds(agentInstanceIds, true);
  }

  /** Denies pending requests attributed to one of the selected agents. */
  public denyForAgentInstanceIds(
    agentInstanceIds: ReadonlySet<string>,
  ): number {
    return this.resolveForAgentInstanceIds(agentInstanceIds, false);
  }

  private resolveForAgentInstanceIds(
    agentInstanceIds: ReadonlySet<string>,
    approved: boolean,
  ): number {
    let resolved = 0;
    for (const [id, pending] of [...this.#pending]) {
      const agentInstanceId = pending.attribution.agentInstanceId;
      if (approved && pending.explicit) continue;
      if (
        agentInstanceId === undefined ||
        !agentInstanceIds.has(agentInstanceId)
      ) {
        continue;
      }
      this.#pending.delete(id);
      pending.resolve(approved);
      resolved += 1;
    }
    return resolved;
  }

  /** Denies everything still pending, e.g. during shutdown. */
  public denyAll(): void {
    this.resolveAll(false);
  }

  public resolveAll(approved: boolean): void {
    for (const [id, pending] of [...this.#pending]) {
      if (approved && pending.explicit) continue;
      this.#pending.delete(id);
      pending.resolve(approved);
    }
  }
}

export class ApprovalPolicyController {
  public get permitsDecisions(): boolean {
    return this.#policy !== "never";
  }
  #policy: DesktopPreferences["approvalPolicy"];
  #autoApprovedAgentInstanceIds: AutoApprovedAgentInstanceIds;

  public constructor(
    policy: DesktopPreferences["approvalPolicy"],
    private readonly approvals: ApprovalCoordinator,
    autoApprovedAgentInstanceIds: AutoApprovedAgentInstanceIds = new Set(),
  ) {
    this.#policy = policy;
    this.#autoApprovedAgentInstanceIds = autoApprovedAgentInstanceIds;
  }

  public readonly request = (
    request: ToolApprovalRequest,
  ): Promise<boolean> => {
    if (this.#policy === "never") return Promise.resolve(false);
    if (
      request.metadata.name === "ableton_decision_agents" &&
      request.arguments.action === "grant-decision-agent-actions"
    )
      return this.approvals.request(request);
    if (this.#policy === "approve-all") return Promise.resolve(true);
    if (
      request.agentInstanceId !== undefined &&
      this.#getAutoApprovedAgentInstanceIds().has(request.agentInstanceId)
    ) {
      return Promise.resolve(true);
    }
    return this.approvals.request(request);
  };

  public readonly askForReads = (): boolean => this.#policy === "always";

  public setPolicy(policy: DesktopPreferences["approvalPolicy"]): void {
    this.#policy = policy;
    if (policy === "approve-all") this.approvals.resolveAll(true);
    if (policy === "never") this.approvals.resolveAll(false);
    if (policy === "always" || policy === "risky") {
      this.#approvePendingOverrides();
    }
  }

  public setAutoApprovedAgentInstanceIds(
    autoApprovedAgentInstanceIds: AutoApprovedAgentInstanceIds,
  ): void {
    const previous = this.#getAutoApprovedAgentInstanceIds();
    this.#autoApprovedAgentInstanceIds = autoApprovedAgentInstanceIds;
    if (this.#policy === "always" || this.#policy === "risky") {
      const added = new Set(
        [...this.#getAutoApprovedAgentInstanceIds()].filter(
          (id) => !previous.has(id),
        ),
      );
      if (added.size > 0) {
        this.approvals.approveForAgentInstanceIds(added);
      }
    }
  }

  #getAutoApprovedAgentInstanceIds(): ReadonlySet<string> {
    return typeof this.#autoApprovedAgentInstanceIds === "function"
      ? this.#autoApprovedAgentInstanceIds()
      : this.#autoApprovedAgentInstanceIds;
  }

  #approvePendingOverrides(): void {
    this.approvals.approveForAgentInstanceIds(
      this.#getAutoApprovedAgentInstanceIds(),
    );
  }
}
