import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron, expect } from "@playwright/test";
import { sendAutomationMessage } from "@ableton-agent/debug-control";
import { automationDiscoveryDescriptorSchema } from "@ableton-agent/debug-control/contracts";
import type { ApprovalRequest } from "../../apps/desktop/src/contracts.js";
import type { ApprovalOwner } from "./acceptance-approvals.js";
import { AcceptanceEvents } from "./acceptance-events.js";
import { closeOwnedPackagedApplication } from "./packaged-cleanup.js";
import { finderLikeEnvironment } from "./packaged-paths.js";

/** Run one attributable turn, with a fresh packaged Default and normal approvals. */
export async function runPackagedMessage(options: {
  executablePath: string;
  root: string;
  cwd: string;
  message: string;
  allow: (approval: ApprovalRequest, owner: ApprovalOwner) => boolean;
}) {
  const profile = join(options.root, "profile");
  const descriptorPath = join(profile, "automation-endpoint.json");
  await mkdir(profile, { mode: 0o700 });
  const application = await electron.launch({
    executablePath: options.executablePath,
    args: [
      "--automation",
      "--automation-profile",
      profile,
      "--automation-descriptor",
      descriptorPath,
      "--automation-agent",
      "default",
    ],
    cwd: options.cwd,
    env: finderLikeEnvironment({
      LIVE_AGENT_PROFILE: "automation",
      ORCHESTRA_GROUP_SET: undefined,
    }),
    artifactsDir: join(options.root, "electron-artifacts"),
  });
  try {
    assert.ok(
      await application.evaluate(
        ({ app }) =>
          app.isPackaged &&
          app.getAppPath().endsWith("app.asar") &&
          !process.argv.includes("--automation-yolo"),
      ),
    );
    const page = await application.firstWindow();
    await expect
      .poll(
        async () => {
          try {
            return automationDiscoveryDescriptorSchema.parse(
              JSON.parse(await readFile(descriptorPath, "utf8")),
            ).processId;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(application.process().pid);
    assert.equal(
      await page.evaluate(
        async () => (await window.desktop.preferences.get()).approvalPolicy,
      ),
      "risky",
    );
    const target = await (async () => {
      for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
        const state = await page.evaluate(async () => {
          const api = window.desktop;
          const output = await api.outputs.list();
          const session = (await api.agent.getSessions()).find(
            (s) => s.id === output.activeSessionId,
          );
          const agent = (await api.agents.listActive()).find(
            (a) => a.id === session?.selectedAgentInstanceId,
          );
          return {
            sessionId: session?.id,
            agent,
            auth: await api.agents.getAuthStatus(),
            lifecycle: await api.lifecycle.get(),
            connection: await api.ableton.getStatus(),
          };
        });
        if (state.lifecycle === "ready" && state.auth.state !== "authenticated")
          throw new Error(
            `Packaged authentication prerequisite: ${state.auth.state}`,
          );
        const { agent, sessionId } = state;
        if (
          agent?.lifecycle === "ready" &&
          agent.sdkSessionId &&
          sessionId &&
          state.auth.state === "authenticated" &&
          state.connection.state === "connected"
        ) {
          assert.ok(
            agent.definitionName === "default" &&
              !agent.modified &&
              !agent.autoApprove &&
              agent.mode !== "plan",
            "Unmodified Default agent with normal approvals required",
          );
          return {
            appSessionId: sessionId,
            agentInstanceId: agent.id,
            sdkSessionId: agent.sdkSessionId,
          };
        }
        await delay(250);
      }
      throw new Error("Packaged agent or Live connection not ready");
    })();
    const events = new AcceptanceEvents();
    const unsubscribe = await events.attach(page);
    const accepted = await sendAutomationMessage({
      descriptorPath,
      expectedTarget: target,
      message: options.message,
    });
    assert.deepEqual(accepted.turn?.target, target);
    const owner = {
      operationId: accepted.messageId,
      appSessionId: target.appSessionId,
      agentId: target.agentInstanceId,
      conversationId: target.sdkSessionId,
    };
    let answer: string | undefined;
    let completed = false;
    let cursor = 0;
    for (
      const deadline = Date.now() + 180_000;
      answer === undefined || !completed;
    ) {
      assert.ok(Date.now() < deadline, "Timed out waiting for packaged turn");
      for (const event of events.read().slice(cursor)) {
        cursor++;
        if (event.type === "approval.requested") {
          assert.ok(
            event.operationId === owner.operationId &&
              event.appSessionId === owner.appSessionId &&
              event.agentInstanceId === owner.agentId &&
              event.sdkSessionId === owner.conversationId,
            "Foreign approval; not resolved",
          );
          const { tool } = event.approval;
          const allowed =
            !event.approval.destructive &&
            tool?.argumentsComplete &&
            options.allow(event.approval, owner);
          assert.ok(
            await page.evaluate(
              ({ id, decision }) =>
                window.desktop.approvals.resolve(id, decision),
              {
                id: event.approval.id,
                decision: allowed ? ("approve" as const) : ("deny" as const),
              },
            ),
          );
          assert.ok(
            allowed,
            `Unexpected approval: ${tool?.name}/${tool?.action} (${event.approval.risk}); ${JSON.stringify(tool?.arguments).slice(0, 2000)}`,
          );
        }
        if (
          !("agentInstanceId" in event) ||
          event.agentInstanceId !== target.agentInstanceId ||
          !("sdkSessionId" in event) ||
          event.sdkSessionId !== target.sdkSessionId
        )
          continue;
        if (
          event.type === "agent.message_complete" &&
          event.messageId === accepted.turn?.assistantMessageId
        )
          answer = event.content;
        if (
          event.type === "operation.changed" &&
          event.operation.id === accepted.messageId
        ) {
          assert.ok(
            !["partial", "failed", "cancelled"].includes(
              event.operation.status,
            ),
            `Turn ${event.operation.status}`,
          );
          completed = event.operation.status === "completed";
        }
      }
      await delay(100);
    }
    await unsubscribe();
    return { messageId: accepted.messageId, answer };
  } finally {
    assert.ok(
      (await closeOwnedPackagedApplication(application)).successful,
      "Owned Desktop cleanup failed",
    );
  }
}
