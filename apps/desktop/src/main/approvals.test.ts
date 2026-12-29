import { describe, expect, it, vi } from "vitest";

import {
  resolveAbletonToolMetadata,
  type ToolApprovalRequest,
} from "@ableton-agent/tools";

import { appEventSchema, type ApprovalRequest } from "../contracts.js";
import {
  type ApprovalAttribution,
  ApprovalCoordinator,
  ApprovalPolicyController,
  toDesktopApproval,
} from "./approvals.js";

const baseRequest = {
  metadata: resolveAbletonToolMetadata("ableton_transport", {
    action: "set-tempo",
    tempo: 128,
  })!,
  arguments: { action: "set-tempo", tempo: 128 },
};

function requestFor(agentInstanceId?: string): ToolApprovalRequest {
  return {
    ...baseRequest,
    ...(agentInstanceId === undefined ? {} : { agentInstanceId }),
  };
}

describe("ApprovalPolicyController", () => {
  it("requires explicit launch permission even when broad approvals change", async () => {
    const approvals = new ApprovalCoordinator();
    const publish = vi.fn<(request: ApprovalRequest) => boolean>(() => true);
    approvals.setPublisher(publish);
    const policy = new ApprovalPolicyController("approve-all", approvals);
    const args = {
      action: "grant-decision-agent-actions",
      agentId: crypto.randomUUID(),
      expectedVersion: 1,
    };
    const pending = policy.request({
      metadata: resolveAbletonToolMetadata("ableton_decision_agents", args)!,
      arguments: args,
      agentInstanceId: "drummer",
    });
    policy.setPolicy("risky");
    policy.setAutoApprovedAgentInstanceIds(new Set(["drummer"]));
    policy.setPolicy("approve-all");
    expect(approvals.pendingCount).toBe(1);
    approvals.resolve(publish.mock.calls[0]![0].id, "deny");
    await expect(pending).resolves.toBe(false);
  });
  it.each(["always", "risky"] as const)(
    "auto-approves attributed YOLO agents under %s",
    async (policy) => {
      const publish = vi.fn(() => false);
      const approvals = new ApprovalCoordinator();
      approvals.setPublisher(publish);
      const controller = new ApprovalPolicyController(
        policy,
        approvals,
        new Set(["agent-a"]),
      );

      await expect(controller.request(requestFor("agent-a"))).resolves.toBe(
        true,
      );
      await expect(controller.request(requestFor("agent-b"))).resolves.toBe(
        false,
      );
      await expect(controller.request(requestFor())).resolves.toBe(false);
      expect(publish).toHaveBeenCalledTimes(2);
    },
  );

  it("gives global policies precedence over YOLO overrides", async () => {
    const approvals = new ApprovalCoordinator();
    const controller = new ApprovalPolicyController(
      "never",
      approvals,
      new Set(["agent-a"]),
    );

    await expect(controller.request(requestFor("agent-a"))).resolves.toBe(
      false,
    );

    controller.setPolicy("approve-all");
    await expect(controller.request(requestFor("agent-b"))).resolves.toBe(true);
    expect(controller.askForReads()).toBe(false);
  });

  it("keeps stable callbacks while replacing policy and override providers", async () => {
    let autoApproved = new Set(["agent-a"]);
    const controller = new ApprovalPolicyController(
      "risky",
      new ApprovalCoordinator(),
      () => autoApproved,
    );
    const requestCallback = controller.request;
    const readCallback = controller.askForReads;

    await expect(requestCallback(requestFor("agent-a"))).resolves.toBe(true);
    autoApproved = new Set(["agent-b"]);
    await expect(requestCallback(requestFor("agent-b"))).resolves.toBe(true);

    controller.setAutoApprovedAgentInstanceIds(new Set(["agent-c"]));
    await expect(requestCallback(requestFor("agent-c"))).resolves.toBe(true);
    expect(readCallback()).toBe(false);
    controller.setPolicy("always");
    expect(controller.request).toBe(requestCallback);
    expect(controller.askForReads).toBe(readCallback);
    expect(readCallback()).toBe(true);
  });

  it("removes overrides without changing existing prompt behavior", async () => {
    const approvals = new ApprovalCoordinator();
    approvals.setPublisher(vi.fn(() => false));
    const controller = new ApprovalPolicyController(
      "risky",
      approvals,
      new Set(["agent-a"]),
    );

    await expect(controller.request(requestFor("agent-a"))).resolves.toBe(true);
    controller.setAutoApprovedAgentInstanceIds(new Set());
    await expect(controller.request(requestFor("agent-a"))).resolves.toBe(
      false,
    );
  });

  it("does not resolve pending approvals when an override is removed", async () => {
    const approvals = new ApprovalCoordinator();
    approvals.setPublisher(vi.fn(() => true));
    const agentA = approvals.request(requestFor("agent-a"));
    const agentB = approvals.request(requestFor("agent-b"));
    const controller = new ApprovalPolicyController(
      "risky",
      approvals,
      new Set(["agent-a", "agent-b"]),
    );

    controller.setAutoApprovedAgentInstanceIds(new Set(["agent-b"]));

    expect(approvals.pendingCount).toBe(2);
    approvals.resolveAll(false);
    await expect(agentA).resolves.toBe(false);
    await expect(agentB).resolves.toBe(false);
  });

  it("applies global transitions to all pending requests", async () => {
    const approvals = new ApprovalCoordinator();
    approvals.setPublisher(vi.fn(() => true));
    const controller = new ApprovalPolicyController("risky", approvals);
    const approvePending = controller.request(requestFor("agent-a"));

    expect(approvals.pendingCount).toBe(1);
    controller.setPolicy("approve-all");

    await expect(approvePending).resolves.toBe(true);
    controller.setPolicy("risky");
    const denyPending = controller.request(requestFor("agent-b"));
    expect(approvals.pendingCount).toBe(1);
    controller.setPolicy("never");
    await expect(denyPending).resolves.toBe(false);
    expect(approvals.pendingCount).toBe(0);
  });
});

describe("ApprovalCoordinator", () => {
  it("exposes detached original tool arguments for exact approval matching", () => {
    const request = {
      ...baseRequest,
      arguments: { ...baseRequest.arguments, target: { index: 1 } },
    };
    const approval = toDesktopApproval("approval-1", request);
    expect(approval.tool).toEqual({
      name: "ableton_transport",
      action: "set-tempo",
      arguments: request.arguments,
      argumentsComplete: true,
    });
    request.arguments.target.index = 9;
    expect(approval.tool?.arguments).toMatchObject({ target: { index: 1 } });
    expect(
      appEventSchema.parse({
        type: "approval.requested",
        approval,
        agentInstanceId: "00000000-0000-4000-8000-000000000001",
        sdkSessionId: "sdk-1",
      }),
    ).toMatchObject({
      approval: { tool: approval.tool },
      sdkSessionId: "sdk-1",
    });
  });

  it("marks redacted, truncated, binary and circular arguments unsuitable for exact approval", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const extra of [
      { note: "Authorization: Bearer private-test-credential" },
      { password: "private-test-credential" },
      { content: "x".repeat(40_000) },
      { samples: new Uint8Array([1, 2, 3]) },
      circular,
    ]) {
      const approval = toDesktopApproval("approval-1", {
        ...baseRequest,
        arguments: { ...baseRequest.arguments, extra },
      });
      expect(approval.tool?.argumentsComplete).toBe(false);
      expect(JSON.stringify(approval)).not.toContain("private-test-credential");
      expect(JSON.stringify(approval).length).toBeLessThan(40_000);
    }
  });

  it("discloses Session launch and cancellation side effects before approval", () => {
    const args = {
      action: "play-session-and-listen",
      listenerIds: ["listener-1"],
      durationBeats: 4,
    };
    const approval = toDesktopApproval("session-approval", {
      metadata: resolveAbletonToolMetadata("ableton_listening", args)!,
      arguments: args,
    });
    expect(approval.risk).toBe("medium");
    expect(approval.summary).toContain("Launches the selected Session clip");
    expect(approval.summary).toContain(
      "Playback stays running after completion, failure or cancellation",
    );
    expect(approval.summary).toContain(
      "other selected Session sources may resume",
    );
    expect(approval.summary).toContain(
      "Cancel stops capture only and cannot retract an accepted launch",
    );
    expect(approval.summary).not.toContain("reversible");
    expect(approval.changes).toContain("durationBeats: 4");
    expect(toDesktopApproval("other-approval", baseRequest).summary).toContain(
      "reversible, instant operation",
    );
    const arrangementArgs = {
      action: "play-arrangement-and-listen",
      listenerIds: args.listenerIds,
      startBeat: 0,
      endBeat: 4,
    };
    expect(
      toDesktopApproval("arrangement-approval", {
        metadata: resolveAbletonToolMetadata(
          "ableton_listening",
          arrangementArgs,
        )!,
        arguments: arrangementArgs,
      }).summary,
    ).toContain("reversible, long operation");
  });

  it("presents grouped tools with operation-specific titles and actions", () => {
    expect(toDesktopApproval("approval-1", baseRequest)).toMatchObject({
      id: "approval-1",
      title: "Set Ableton tempo",
      risk: "medium",
      changes: ['action: "set-tempo"', "tempo: 128"],
    });
  });

  it("publishes and stores request attribution", async () => {
    const approvals = new ApprovalCoordinator();
    let approvalId = "";
    const publish = vi.fn(
      (approval: ApprovalRequest, attribution: ApprovalAttribution) => {
        approvalId = approval.id;
        expect(attribution).toEqual({
          agentInstanceId: "agent-a",
          sdkSessionId: "session-a",
        });
        return true;
      },
    );
    approvals.setPublisher(publish);

    const pending = approvals.request({
      ...requestFor("agent-a"),
      sdkSessionId: "session-a",
    });
    approvals.resolve(approvalId, "approve");

    await expect(pending).resolves.toBe(true);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("bounds and redacts session attribution without changing ordinary denial cleanup", async () => {
    const approvals = new ApprovalCoordinator();
    const publish = vi.fn<
      (approval: ApprovalRequest, attribution: ApprovalAttribution) => boolean
    >(() => true);
    const unpublish = approvals.setPublisher(publish);
    const pending = approvals.request({
      ...requestFor("agent-a"),
      sdkSessionId: `Bearer private-test-credential ${"s".repeat(512)}`,
      trace: {
        traceId: "Bearer private-test-credential",
        correlationId: "sdk-turn",
        causationId: `secret=private-test-credential ${"c".repeat(512)}`,
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain(
      "private-test-credential",
    );
    const attribution = publish.mock.calls[0]?.[1];
    expect(attribution?.sdkSessionId?.length).toBeLessThanOrEqual(256);
    expect(attribution?.trace?.correlationId).toBe("sdk-turn");
    expect(attribution?.trace?.causationId.length).toBeLessThanOrEqual(256);
    unpublish();
    await expect(pending).resolves.toBe(false);
    expect(approvals.pendingCount).toBe(0);
  });

  it("approves pending requests only for targeted agents", async () => {
    const approvals = new ApprovalCoordinator();
    approvals.setPublisher(vi.fn(() => true));
    const agentA = approvals.request(requestFor("agent-a"));
    const agentB = approvals.request(requestFor("agent-b"));
    const unattributed = approvals.request(requestFor());

    expect(approvals.approveForAgentInstanceIds(new Set(["agent-a"]))).toBe(1);
    await expect(agentA).resolves.toBe(true);
    expect(approvals.pendingCount).toBe(2);

    expect(approvals.denyForAgentInstanceIds(new Set(["agent-b"]))).toBe(1);
    await expect(agentB).resolves.toBe(false);
    expect(approvals.pendingCount).toBe(1);
    approvals.denyAll();
    await expect(unattributed).resolves.toBe(false);
  });

  it("approves already-pending requests when an override is enabled", async () => {
    const approvals = new ApprovalCoordinator();
    approvals.setPublisher(vi.fn(() => true));
    const controller = new ApprovalPolicyController("risky", approvals);
    const agentA = controller.request(requestFor("agent-a"));
    const agentB = controller.request(requestFor("agent-b"));
    const unattributed = controller.request(requestFor());

    controller.setAutoApprovedAgentInstanceIds(new Set(["agent-a"]));

    await expect(agentA).resolves.toBe(true);
    expect(approvals.pendingCount).toBe(2);
    approvals.resolveAll(false);
    await expect(agentB).resolves.toBe(false);
    await expect(unattributed).resolves.toBe(false);
  });
});
